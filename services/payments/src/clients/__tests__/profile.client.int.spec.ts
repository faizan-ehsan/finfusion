import { createServer, type Server } from 'node:http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ProfileClient } from '../profile.client.js';

/**
 * The client's failure translation is what the rest of the service reasons
 * about: "no such handle" must be a 404 the user sees as a typo, while "profile
 * service is down" must be a 503 the user sees as try-again. Collapsing the two
 * would either hide an outage or accuse the user of mistyping a valid handle.
 */
let server: Server;
let base: string;
let mode: 'ok' | '404' | '500' | 'garbage' = 'ok';

beforeAll(async () => {
  server = createServer((req, res) => {
    if (req.headers['x-internal-key'] !== 'dev-internal-key') {
      res.writeHead(401).end('{}');
      return;
    }
    const url = new URL(req.url ?? '/', 'http://localhost');

    if (mode === '404') return void res.writeHead(404).end('{}');
    if (mode === '500') return void res.writeHead(500).end('{}');
    if (mode === 'garbage') return void res.writeHead(200).end('not json at all');

    if (url.pathname === '/api/v1/internal/profile/resolve') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(
        JSON.stringify({
          userId: 'u-1',
          displayName: 'Ayesha Khan',
          tag: 'ayesha',
          avatarKey: null,
          matchedOn: 'tag',
        }),
      );
    }
    if (url.pathname === '/api/v1/internal/profile/display-names') {
      res.writeHead(200, { 'content-type': 'application/json' });
      return void res.end(JSON.stringify({ data: { 'u-1': 'Ayesha Khan' } }));
    }
    res.writeHead(404).end('{}');
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  process.env.USER_PROFILE_SERVICE_URL = base;
  process.env.INTERNAL_API_KEY = 'dev-internal-key';
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('ProfileClient.resolve', () => {
  it('returns the recipient on a match', async () => {
    mode = 'ok';
    await expect(new ProfileClient().resolve('@ayesha')).resolves.toMatchObject({
      userId: 'u-1',
      displayName: 'Ayesha Khan',
      matchedOn: 'tag',
    });
  });

  it('turns a 404 into "no such handle", not an outage', async () => {
    mode = '404';
    await expect(new ProfileClient().resolve('@nobody')).rejects.toThrow(/No account matches/i);
  });

  it('turns a 500 into an outage, not a typo', async () => {
    mode = '500';
    await expect(new ProfileClient().resolve('@ayesha')).rejects.toThrow(/unavailable|failed/i);
  });

  it('reports an unreachable service rather than hanging on it', async () => {
    mode = 'ok';
    process.env.USER_PROFILE_SERVICE_URL = 'http://127.0.0.1:1';
    try {
      await expect(new ProfileClient().resolve('@ayesha')).rejects.toThrow(/unavailable/i);
    } finally {
      process.env.USER_PROFILE_SERVICE_URL = base;
    }
  });

  it('URL-encodes a handle so an email or + in a phone number survives the trip', async () => {
    mode = 'ok';
    // A raw '+' in a query string decodes as a space, which would silently turn
    // "+923001234567" into " 923001234567" and resolve nobody.
    await expect(new ProfileClient().resolve('+92 300 1234567')).resolves.toBeTruthy();
    await expect(new ProfileClient().resolve('ayesha+bills@example.com')).resolves.toBeTruthy();
  });
});

describe('ProfileClient.displayNames', () => {
  it('skips the round-trip entirely for an empty list', async () => {
    mode = '500'; // would throw if a request were actually made
    await expect(new ProfileClient().displayNames([])).resolves.toEqual({});
  });

  it('returns the map on success', async () => {
    mode = 'ok';
    await expect(new ProfileClient().displayNames(['u-1', 'u-2'])).resolves.toEqual({
      'u-1': 'Ayesha Khan',
    });
  });

  it('raises rather than silently returning no names on a server error', async () => {
    mode = '500';
    await expect(new ProfileClient().displayNames(['u-1'])).rejects.toThrow(/failed|unavailable/i);
  });
});
