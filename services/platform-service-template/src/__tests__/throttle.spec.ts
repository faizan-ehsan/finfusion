import { describe, expect, it } from 'vitest';
import { clientAddress, throttleTracker } from '../throttle/throttle-tracker.js';

describe('throttleTracker', () => {
  it('counts a signed-in request against the account, not the address', () => {
    expect(throttleTracker({ user: { sub: 'u-1' }, socket: { remoteAddress: '127.0.0.1' } })).toBe('user:u-1');
  });

  it('gives two accounts behind the same gateway separate budgets', () => {
    const a = throttleTracker({ user: { sub: 'u-1' }, socket: { remoteAddress: '127.0.0.1' } });
    const b = throttleTracker({ user: { sub: 'u-2' }, socket: { remoteAddress: '127.0.0.1' } });
    expect(a).not.toBe(b);
  });

  it('counts an anonymous request against the client the gateway names', () => {
    expect(
      throttleTracker({ headers: { 'x-forwarded-for': '203.0.113.9' }, socket: { remoteAddress: '::ffff:127.0.0.1' } }),
    ).toBe('ip:203.0.113.9');
  });

  it('ignores a bearer token it has not verified', () => {
    // No `req.user`: the auth guard did not accept it, so a forged `sub` must
    // not be able to spend someone else's budget.
    const forged = Buffer.from(JSON.stringify({ sub: 'victim' })).toString('base64url');
    expect(
      throttleTracker({ headers: { authorization: `Bearer x.${forged}.y` }, socket: { remoteAddress: '198.51.100.4' } }),
    ).toBe('ip:198.51.100.4');
  });
});

describe('clientAddress', () => {
  it('trusts X-Forwarded-For only from the gateway, and only its last entry', () => {
    expect(clientAddress('127.0.0.1', '10.0.0.1, 203.0.113.9')).toBe('203.0.113.9');
    expect(clientAddress('::1', ['10.0.0.1', '203.0.113.9'])).toBe('203.0.113.9');
    expect(clientAddress('198.51.100.4', '203.0.113.9')).toBe('198.51.100.4');
  });

  it('falls back to the peer when the header is missing or holds no address', () => {
    expect(clientAddress('127.0.0.1', undefined)).toBe('127.0.0.1');
    expect(clientAddress('127.0.0.1', 'not-an-ip')).toBe('127.0.0.1');
    expect(clientAddress(undefined, undefined)).toBe('unknown');
  });
});
