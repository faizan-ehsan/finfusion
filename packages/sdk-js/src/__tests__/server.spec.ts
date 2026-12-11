import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { FinFusionApiError, FinFusionSignatureError, createServerClient, signRequest, verifyWebhook } from '../server.js';

/*
 * Fixed vectors, computed once from the formulas in the README ("The server
 * API") and `docs/merchant/webhook-signing.md` — not from this code — so a
 * change to how this package signs breaks a test rather than an integration.
 */
const BODY = '{"amount":"25.00","asset":"USD"}';
const BODY_SHA = '0f2520b62cdcd75554e9261e26d1c6be8b03a11d85a7c4f944d5c6addd6fe72f';
const REQUEST_MAC = '187441f97b3f4335be8aa991d19c8baa81b22f0d49b1f32425e387d0875c272c';
const EVENT = '{"id":"9b2f0c4e-0000-4000-8000-000000000001","object":"event","type":"payment.succeeded"}';
const EVENT_MAC = 'ef255764a798b72049c338a35c2ad1778b882f5fa17b575fadaf3add298428ac';

describe('signing a server API request', () => {
  it('reproduces the published vector', () => {
    expect(createHash('sha256').update(BODY).digest('hex')).toBe(BODY_SHA);
    const headers = signRequest({
      secret: 'sk_test_secret',
      keyId: 'ffk_test_abc',
      method: 'post',
      path: '/api/v1/merchant-api/checkout/sessions',
      body: BODY,
      timestamp: 1_790_000_000,
      nonce: '0123456789abcdef0123456789abcdef',
    });
    expect(headers).toEqual({
      'x-ff-key': 'ffk_test_abc',
      'x-ff-timestamp': '1790000000',
      'x-ff-nonce': '0123456789abcdef0123456789abcdef',
      'x-ff-signature': `v1=${REQUEST_MAC}`,
    });
  });

  it('uses a fresh nonce every time', () => {
    const a = signRequest({ secret: 's', keyId: 'k', method: 'GET', path: '/x', body: '' });
    const b = signRequest({ secret: 's', keyId: 'k', method: 'GET', path: '/x', body: '' });
    expect(a['x-ff-nonce']).not.toBe(b['x-ff-nonce']);
    expect(a['x-ff-nonce']).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('the server client', () => {
  function client(answer: { status: number; body: unknown }) {
    const fetch = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(answer.body), { status: answer.status }));
    const c = createServerClient({ keyId: 'ffk_test_abc', secret: 'sk_test_secret', apiUrl: 'http://localhost:8080/api/v1/', fetch: fetch as unknown as typeof globalThis.fetch });
    return { c, fetch };
  }

  it('signs exactly the path and body it sends, with an Idempotency-Key on every POST', async () => {
    const { c, fetch } = client({ status: 201, body: { id: 's1', url: 'u', status: 'open' } });
    await c.checkoutSessions.create({ amount: '25.00', asset: 'USD' }, { idempotencyKey: 'order-42' });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('http://localhost:8080/api/v1/merchant-api/checkout/sessions');
    const h = init!.headers as Record<string, string>;
    expect(init!.method).toBe('POST');
    expect(init!.body).toBe(BODY);
    expect(h['idempotency-key']).toBe('order-42');
    const hash = createHash('sha256').update(BODY).digest('hex');
    const mac = createHmac('sha256', 'sk_test_secret').update(`${h['x-ff-timestamp']}.${h['x-ff-nonce']}.POST./api/v1/merchant-api/checkout/sessions.${hash}`).digest('hex');
    expect(h['x-ff-signature']).toBe(`v1=${mac}`);

    await c.refunds.create({ paymentId: '6f1c0a52-3d5e-4b7a-9c1d-2e4f6a8b0c1d' });
    expect((fetch.mock.calls[1]![1]!.headers as Record<string, string>)['idempotency-key']).toMatch(/^[0-9a-f-]{36}$/);
  });

  it('signs the query on a GET, and sends no body', async () => {
    const { c, fetch } = client({ status: 200, body: { data: [], meta: {} } });
    await c.payments.list({ status: 'succeeded', limit: '10' });
    const [url, init] = fetch.mock.calls[0]!;
    expect(url).toBe('http://localhost:8080/api/v1/merchant-api/payments?status=succeeded&limit=10');
    expect(init!.body).toBeUndefined();
    const h = init!.headers as Record<string, string>;
    const hash = createHash('sha256').update('').digest('hex');
    const mac = createHmac('sha256', 'sk_test_secret')
      .update(`${h['x-ff-timestamp']}.${h['x-ff-nonce']}.GET./api/v1/merchant-api/payments?status=succeeded&limit=10.${hash}`)
      .digest('hex');
    expect(h['x-ff-signature']).toBe(`v1=${mac}`);
    expect(h['idempotency-key']).toBeUndefined();
  });

  it('reaches every resource at the path the platform serves it', async () => {
    const { c, fetch } = client({ status: 200, body: { id: 'x', status: 'open', data: [], meta: {} } });
    const S = '6f1c0a52-3d5e-4b7a-9c1d-2e4f6a8b0c1d';
    await c.checkoutSessions.retrieve(S);
    await c.checkoutSessions.expire(S);
    await c.payments.retrieve(S);
    await c.events.list();
    await c.events.list({ type: 'payment.succeeded' });
    expect(fetch.mock.calls.map(([url, init]) => `${init!.method} ${url}`)).toEqual([
      `GET http://localhost:8080/api/v1/merchant-api/checkout/sessions/${S}`,
      `POST http://localhost:8080/api/v1/merchant-api/checkout/sessions/${S}/expire`,
      `GET http://localhost:8080/api/v1/merchant-api/payments/${S}`,
      'GET http://localhost:8080/api/v1/merchant-api/events',
      'GET http://localhost:8080/api/v1/merchant-api/events?type=payment.succeeded',
    ]);
  });

  it('answers an empty body with null, and an error without the envelope with the status', async () => {
    const empty = vi.fn(async () => new Response('', { status: 200 }));
    const c1 = createServerClient({ keyId: 'ffk_test_abc', secret: 's', apiUrl: 'http://x/api/v1', fetch: empty });
    await expect(c1.request('GET', 'merchant-api/account')).resolves.toBeNull();
    const bare = vi.fn(async () => new Response('', { status: 503 }));
    const c2 = createServerClient({ keyId: 'ffk_test_abc', secret: 's', apiUrl: 'http://x/api/v1', fetch: bare });
    await expect(c2.request('GET', 'merchant-api/account')).rejects.toMatchObject({ status: 503, code: 'error' });
    expect(() => createServerClient({ keyId: 'ffk_test_abc', secret: '', apiUrl: 'http://x' })).toThrow(/secret/);
  });

  it('turns the platform’s error envelope into an error with its code and details', async () => {
    const { c } = client({ status: 400, body: { error: { code: 'validation_error', message: 'At most 10.00 USD', details: [{ field: 'amount', issue: 'exceeds_refundable' }] } } });
    const e = await c.refunds.create({ paymentId: '6f1c0a52-3d5e-4b7a-9c1d-2e4f6a8b0c1d', amount: '99.00' }).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(FinFusionApiError);
    expect(e).toMatchObject({ status: 400, code: 'validation_error', message: 'At most 10.00 USD', details: [{ issue: 'exceeds_refundable' }] });
  });

  it('refuses an id that could be a path, and a key that is not one', async () => {
    const { c, fetch } = client({ status: 200, body: {} });
    expect(() => c.payments.retrieve('../keys')).toThrow(/not an id/);
    expect(fetch).not.toHaveBeenCalled();
    expect(() => createServerClient({ keyId: 'sk_live', secret: 'x', apiUrl: 'http://x' })).toThrow(/API key id/);
  });
});

describe('verifying a webhook', () => {
  const headers = (sig: string, ts = '1790000000') => ({ 'x-ff-timestamp': ts, 'x-ff-signature': sig });
  const now = 1_790_000_100;

  it('accepts the published vector and returns the event', () => {
    expect(verifyWebhook(EVENT, headers(`v1=${EVENT_MAC}`), 'whsec_demo', { now })).toMatchObject({ type: 'payment.succeeded' });
    expect(verifyWebhook(Buffer.from(EVENT), new Headers(headers(`v1=${EVENT_MAC}`)), 'whsec_demo', { now }).id).toBe('9b2f0c4e-0000-4000-8000-000000000001');
  });

  it('reads the timestamp from the header it signs — doc 12 §7, `t=<ts>, v1=<hmac>` — with no X-FF-Timestamp at all', () => {
    expect(verifyWebhook(EVENT, { 'x-ff-signature': `t=1790000000, v1=${EVENT_MAC}` }, 'whsec_demo', { now })).toMatchObject({ type: 'payment.succeeded' });
    // The header's own t= wins: a forged X-FF-Timestamp cannot move the signed time.
    expect(() => verifyWebhook(EVENT, { 'x-ff-timestamp': '1790000000', 'x-ff-signature': `t=1790000001, v1=${EVENT_MAC}` }, 'whsec_demo', { now })).toThrow(FinFusionSignatureError);
  });

  it('accepts any v1 value, and any current secret — a rotation signs with both', () => {
    expect(() => verifyWebhook(EVENT, headers(`v1=${'0'.repeat(64)}, v1=${EVENT_MAC}`), 'whsec_demo', { now })).not.toThrow();
    expect(() => verifyWebhook(EVENT, headers(`v1=${EVENT_MAC}`), ['whsec_new', 'whsec_demo'], { now })).not.toThrow();
  });

  it.each([
    ['the wrong secret', EVENT, headers(`v1=${EVENT_MAC}`), 'whsec_other'],
    ['an altered body', EVENT.replace('succeeded', 'failed'), headers(`v1=${EVENT_MAC}`), 'whsec_demo'],
    ['an old timestamp', EVENT, headers(`v1=${EVENT_MAC}`, '1789990000'), 'whsec_demo'],
    ['no timestamp', EVENT, { 'x-ff-signature': `v1=${EVENT_MAC}` }, 'whsec_demo'],
    ['another scheme only', EVENT, headers(`v0=${EVENT_MAC}`), 'whsec_demo'],
    ['no signature', EVENT, { 'x-ff-timestamp': '1790000000' }, 'whsec_demo'],
  ])('refuses %s', (_why, body, h, secret) => {
    expect(() => verifyWebhook(body, h, secret, { now })).toThrow(FinFusionSignatureError);
  });
});
