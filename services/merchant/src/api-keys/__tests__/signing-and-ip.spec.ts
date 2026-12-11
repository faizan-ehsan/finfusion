import { describe, expect, it } from 'vitest';
import { createHmac } from 'node:crypto';
import {
  TOLERANCE_SECONDS,
  bodyHash,
  signRequest,
  signaturesIn,
  stringToSign,
  verifyRequest,
} from '../signing.js';
import { allowed, clientIp, normalise, parseAllowlist } from '../client-ip.js';
import { keyFromHex, open, randomBase62, seal } from '../../crypto/secrets.js';

const SECRET = 'ffs_test_' + 'a'.repeat(40);
const NOW = 1_790_622_818;
const TS = String(NOW);
const NONCE = 'n0nce_abcdef123456';
const PATH = '/api/v1/merchant-api/refunds?expand=payment';
const BODY = Buffer.from('{"paymentId":"p1","amount":"40.00"}');

function check(overrides: Partial<Parameters<typeof verifyRequest>[0]> = {}) {
  return verifyRequest({
    secret: SECRET,
    timestamp: TS,
    nonce: NONCE,
    signatureHeader: signRequest(SECRET, TS, NONCE, 'POST', PATH, BODY),
    method: 'POST',
    pathWithQuery: PATH,
    rawBody: BODY,
    nowSeconds: NOW,
    ...overrides,
  });
}

describe('request signing', () => {
  it('signs exactly "<timestamp>.<nonce>.<METHOD>.<path>.<sha256(body)>" — the string the guide documents', () => {
    expect(stringToSign(TS, NONCE, 'post', PATH, BODY)).toBe(`${TS}.${NONCE}.POST.${PATH}.${bodyHash(BODY)}`);
    const expected = createHmac('sha256', SECRET).update(`${TS}.${NONCE}.POST.${PATH}.${bodyHash(BODY)}`).digest('hex');
    expect(signRequest(SECRET, TS, NONCE, 'POST', PATH, BODY)).toBe(`v1=${expected}`);
  });

  it('gives two otherwise identical requests different signatures when their nonces differ', () => {
    expect(signRequest(SECRET, TS, NONCE, 'GET', PATH)).not.toBe(signRequest(SECRET, TS, NONCE.replace('a', 'b'), 'GET', PATH));
  });

  it('refuses a changed nonce under the old signature, and a malformed one', () => {
    expect(check({ nonce: 'n0nce_zzzzzz123456' })).toEqual({ ok: false, reason: 'mismatch' });
    expect(check({ nonce: 'short' })).toEqual({ ok: false, reason: 'malformed_nonce' });
    expect(check({ nonce: 'has spaces in it ok?' })).toEqual({ ok: false, reason: 'malformed_nonce' });
    expect(check({ nonce: undefined })).toEqual({ ok: false, reason: 'missing' });
  });

  it('hashes an empty body like any other, so a GET is signed the same way', () => {
    expect(bodyHash(undefined)).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855');
    expect(bodyHash('')).toBe(bodyHash(undefined));
  });

  it('accepts a correct signature', () => {
    expect(check().ok).toBe(true);
  });

  it('refuses a changed amount, method, path or query — each is signed', () => {
    expect(check({ rawBody: Buffer.from('{"paymentId":"p1","amount":"400.00"}') })).toEqual({ ok: false, reason: 'mismatch' });
    expect(check({ method: 'PUT' })).toEqual({ ok: false, reason: 'mismatch' });
    expect(check({ pathWithQuery: '/api/v1/merchant-api/refunds?expand=all' })).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('refuses the right signature under the wrong secret', () => {
    expect(check({ secret: SECRET.replace(/a$/, 'b') })).toEqual({ ok: false, reason: 'mismatch' });
  });

  it('allows five minutes of clock skew either way, and not a second more', () => {
    expect(check({ nowSeconds: NOW + TOLERANCE_SECONDS }).ok).toBe(true);
    expect(check({ nowSeconds: NOW - TOLERANCE_SECONDS }).ok).toBe(true);
    expect(check({ nowSeconds: NOW + TOLERANCE_SECONDS + 1 })).toEqual({ ok: false, reason: 'stale' });
  });

  it('names what is missing or malformed', () => {
    expect(check({ timestamp: undefined })).toEqual({ ok: false, reason: 'missing' });
    expect(check({ signatureHeader: undefined })).toEqual({ ok: false, reason: 'missing' });
    expect(check({ timestamp: '2026-09-30T00:00:00Z' })).toEqual({ ok: false, reason: 'malformed_timestamp' });
  });

  it('accepts any of several v1 signatures, so a secret can be rotated without downtime', () => {
    const old = signRequest('ffs_test_old', TS, NONCE, 'POST', PATH, BODY);
    const current = signRequest(SECRET, TS, NONCE, 'POST', PATH, BODY);
    expect(check({ signatureHeader: `${old}, ${current}` }).ok).toBe(true);
    expect(signaturesIn(`v0=abc, ${current}, v1=nothex`)).toEqual([current.slice(3)]);
  });
});

describe('the client address', () => {
  it('trusts X-Forwarded-For only from the gateway, and only its last entry', () => {
    expect(clientIp('127.0.0.1', '203.0.113.9')).toBe('203.0.113.9');
    // A client claiming an address before the gateway appends the real one.
    expect(clientIp('127.0.0.1', '10.0.0.1, 198.51.100.4')).toBe('198.51.100.4');
    // Directly connected: the header is the caller's claim and is ignored.
    expect(clientIp('198.51.100.7', '203.0.113.9')).toBe('198.51.100.7');
    expect(clientIp('::ffff:127.0.0.1', ['not-an-ip', '203.0.113.9'])).toBe('203.0.113.9');
    expect(clientIp('127.0.0.1', undefined)).toBe('127.0.0.1');
  });

  it('reads a v4-mapped v6 address as v4', () => {
    expect(normalise('::ffff:10.1.2.3')).toBe('10.1.2.3');
    expect(normalise('2001:db8::1')).toBe('2001:db8::1');
  });

  it('matches single addresses and CIDR ranges, v4 and v6', () => {
    const list = ['203.0.113.10', '198.51.100.0/24', '2001:db8::/32'];
    expect(allowed('203.0.113.10', list)).toBe(true);
    expect(allowed('198.51.100.200', list)).toBe(true);
    expect(allowed('2001:db8:1::5', list)).toBe(true);
    expect(allowed('203.0.113.11', list)).toBe(false);
    expect(allowed('garbage', list)).toBe(false);
    expect(allowed('203.0.113.11', [])).toBe(true);
  });

  it('refuses a malformed entry by name, and /0', () => {
    expect(() => parseAllowlist(['203.0.113.300'])).toThrow(/"203.0.113.300"/);
    expect(() => parseAllowlist(['10.0.0.0/33'])).toThrow(/prefix length/);
    expect(() => parseAllowlist(['0.0.0.0/0'])).toThrow(/every address/);
    expect(parseAllowlist([' 10.0.0.0/8 ']).normalised).toEqual(['10.0.0.0/8']);
  });

  it('admits nobody through a stored entry that no longer parses', () => {
    expect(allowed('10.0.0.1', ['not-an-ip'])).toBe(false);
  });
});

describe('secrets at rest', () => {
  const key = keyFromHex('09'.repeat(32));

  it('round-trips, with a fresh IV every time', () => {
    const a = seal(SECRET, key);
    const b = seal(SECRET, key);
    expect(open(a, key)).toBe(SECRET);
    expect(a.iv).not.toBe(b.iv);
    expect(a.ciphertext).not.toContain('ffs_');
  });

  it('throws on tampering or the wrong key, rather than returning garbage', () => {
    const sealed = seal(SECRET, key);
    const flipped = Buffer.from(sealed.ciphertext, 'base64');
    flipped[0] ^= 1;
    expect(() => open({ ...sealed, ciphertext: flipped.toString('base64') }, key)).toThrow();
    expect(() => open(sealed, keyFromHex('0a'.repeat(32)))).toThrow();
    expect(() => keyFromHex('00')).toThrow(/32 bytes/);
  });

  it('draws base62 of the length asked for', () => {
    const s = randomBase62(4000);
    expect(s).toMatch(/^[A-Za-z0-9]{4000}$/);
    // Every symbol turns up — a crude check that none is unreachable.
    expect(new Set(s).size).toBe(62);
  });
});
