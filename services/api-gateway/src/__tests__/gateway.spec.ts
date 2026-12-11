import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import http, { type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createGateway } from '../app.js';

/**
 * The gateway's behaviour, end to end over real sockets (Phase 0–7 audit).
 *
 * Until now the only test read the route table. Everything below has broken at
 * least once in this repo and been found by hand: the preflight that refused
 * `idempotency-key`, the missing `/health/*` paths, the WebSocket upgrade that
 * never subscribed, the X-Forwarded-For an IP allowlist depends on.
 */

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
}

let upstream: Server;
let upstreamUrl: string;
const seen: Seen[] = [];

let gateway: Server;
let base: string;
let limited: Server;
let limitedBase: string;
let clock = 1_000_000;

const listen = (s: Server) =>
  new Promise<string>((resolve) =>
    s.listen(0, '127.0.0.1', () => resolve(`http://127.0.0.1:${(s.address() as AddressInfo).port}`)),
  );
const close = (s: Server | undefined) =>
  new Promise<void>((resolve) => (s ? s.close(() => resolve()) : resolve()));

beforeAll(async () => {
  // A stand-in service: records what reached it, answers 200 with a JSON echo,
  // and accepts WebSocket upgrades on any path.
  upstream = http.createServer((req, res) => {
    seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, url: req.url }));
  });
  upstream.on('upgrade', (req, socket) => {
    seen.push({ method: 'UPGRADE', url: req.url ?? '', headers: req.headers });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n');
    socket.end();
  });
  upstreamUrl = await listen(upstream);

  const env = {
    AUTH_SERVICE_URL: upstreamUrl,
    NOTIFICATION_SERVICE_URL: upstreamUrl,
    // Nothing listens on port 1: the "service is down" case.
    PAYMENTS_SERVICE_URL: 'http://127.0.0.1:1',
  };
  const g = createGateway(env);
  gateway = http.createServer(g.app);
  g.attachUpgrades(gateway);
  base = await listen(gateway);

  const l = createGateway(env, { maxPerWindow: 2, windowMs: 30_000, now: () => clock });
  limited = http.createServer(l.app);
  limitedBase = await listen(limited);
});

afterAll(async () => {
  await Promise.all([close(gateway), close(limited), close(upstream)]);
});

describe('edge headers', () => {
  it('answers a CORS preflight itself, allowing idempotency-key and never x-internal-key', async () => {
    const res = await fetch(`${base}/api/v1/payments/p2p`, { method: 'OPTIONS' });
    expect(res.status).toBe(204);
    const allowed = res.headers.get('access-control-allow-headers') ?? '';
    expect(allowed).toContain('idempotency-key');
    expect(allowed).toContain('authorization');
    expect(allowed).not.toContain('x-internal-key');
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
  });

  it('sets security headers and hides the framework', async () => {
    const res = await fetch(`${base}/health`);
    expect(res.headers.get('x-powered-by')).toBeNull();
    expect(res.headers.get('x-content-type-options')).toBe('nosniff');
    expect(res.headers.get('strict-transport-security')).toBeTruthy();
  });

  it('mints a trace id when there is none, and keeps the caller’s when there is', async () => {
    const minted = await fetch(`${base}/health`);
    expect(minted.headers.get('x-request-id')).toMatch(/^[0-9a-f-]{36}$/);
    const kept = await fetch(`${base}/api/v1/auth/me`, { headers: { 'x-request-id': 'trace-abc' } });
    expect(kept.headers.get('x-request-id')).toBe('trace-abc');
    expect(seen.at(-1)?.headers['x-request-id']).toBe('trace-abc'); // and the service sees it
  });
});

describe('health and docs', () => {
  it('answers every probe path the platform uses', async () => {
    for (const path of ['/health', '/health/live', '/health/ready']) {
      const res = await fetch(`${base}${path}`);
      expect(res.status, path).toBe(200);
      expect(await res.json()).toEqual({ status: 'ok', service: 'api-gateway' });
    }
  });

  it('lists every routed service with its docs URL', async () => {
    const body = (await (await fetch(`${base}/api/docs`)).json()) as {
      services: Array<{ prefix: string; docs: string }>;
    };
    expect(body.services.find((s) => s.prefix === '/api/v1/auth')?.docs).toBe(`${upstreamUrl}/api/docs`);
    expect(body.services.some((s) => s.prefix.includes('internal'))).toBe(false);
  });
});

describe('proxying', () => {
  it('forwards the full path and query unchanged, with the caller appended to X-Forwarded-For', async () => {
    const res = await fetch(`${base}/api/v1/auth/login?x=1`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'a@b.test' }),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get('access-control-allow-origin')).toBe('*');
    const hop = seen.at(-1)!;
    expect(hop).toMatchObject({ method: 'POST', url: '/api/v1/auth/login?x=1' });
    expect(hop.headers['x-forwarded-for']).toContain('127.0.0.1');
  });

  it('matches whole segments only — /api/v1/authx is not /api/v1/auth', async () => {
    const before = seen.length;
    const res = await fetch(`${base}/api/v1/authx/anything`);
    expect(res.status).toBe(404);
    expect(((await res.json()) as { error: { code: string } }).error.code).toBe('not_found');
    expect(seen.length).toBe(before);
  });

  it('never proxies an internal route from the edge', async () => {
    const before = seen.length;
    const res = await fetch(`${base}/api/v1/internal/ledger/post`, { method: 'POST' });
    expect(res.status).toBe(404);
    expect(seen.length).toBe(before);
  });

  it('answers 502 in the error envelope when the owning service is down', async () => {
    const res = await fetch(`${base}/api/v1/payments/p2p`, { headers: { 'x-request-id': 'trace-502' } });
    expect(res.status).toBe(502);
    expect(await res.json()).toEqual({
      error: { code: 'service_unavailable', message: 'Upstream unavailable.', traceId: 'trace-502' },
    });
  });
});

describe('rate limit', () => {
  it('advertises the budget on every response and refuses past it with Retry-After', async () => {
    clock = 5_000_000;
    const first = await fetch(`${limitedBase}/health`);
    expect(first.headers.get('x-ratelimit-limit')).toBe('2');
    expect(first.headers.get('x-ratelimit-remaining')).toBe('1');
    expect(first.headers.get('x-ratelimit-reset')).toBe(String(Math.ceil((5_000_000 + 30_000) / 1000)));
    await fetch(`${limitedBase}/health`);
    const third = await fetch(`${limitedBase}/health`, { headers: { 'x-request-id': 'trace-429' } });
    expect(third.status).toBe(429);
    expect(third.headers.get('retry-after')).toBe('30');
    expect(third.headers.get('x-ratelimit-remaining')).toBe('0');
    expect(await third.json()).toEqual({
      error: { code: 'rate_limited', message: 'Too many requests.', traceId: 'trace-429' },
    });

    clock += 30_001; // the window rolls over
    expect((await fetch(`${limitedBase}/health`)).status).toBe(200);
  });
});

describe('WebSocket upgrades', () => {
  const upgrade = (path: string) =>
    new Promise<'upgraded' | 'refused'>((resolve) => {
      const req = http.request(`${base}${path}`, {
        headers: { Connection: 'Upgrade', Upgrade: 'websocket' },
      });
      req.on('upgrade', (_res, socket) => {
        socket.destroy();
        resolve('upgraded');
      });
      req.on('response', () => resolve('refused'));
      req.on('error', () => resolve('refused'));
      req.end();
    });

  it('carries an upgrade on the notification socket path through to the service', async () => {
    expect(await upgrade('/ws/notifications/?EIO=4&transport=websocket')).toBe('upgraded');
    expect(seen.at(-1)).toMatchObject({ method: 'UPGRADE', url: '/ws/notifications/?EIO=4&transport=websocket' });
    expect(await upgrade('/ws/notifications?EIO=4')).toBe('upgraded');
  });

  it('drops an upgrade for any other path', async () => {
    expect(await upgrade('/ws/elsewhere')).toBe('refused');
    expect(await upgrade('/api/v1/auth/login')).toBe('refused');
  });
});
