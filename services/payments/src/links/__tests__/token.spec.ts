import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { mintLinkToken, newGuestPaymentId, verifyLinkToken } from '../token.js';

const SECRET = 'a-test-secret-that-is-long-enough';
const inAnHour = () => new Date(Date.now() + 3_600_000);

beforeAll(() => {
  process.env.LINK_TOKEN_SECRET = SECRET;
});
afterAll(() => {
  process.env.LINK_TOKEN_SECRET = SECRET;
});

describe('Link tokens', () => {
  it('round-trips a link id and expiry', () => {
    const id = randomUUID();
    const expiry = inAnHour();
    const result = verifyLinkToken(mintLinkToken(id, expiry));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.linkId).toBe(id);
    // Second precision — the token stores epoch seconds.
    expect(Math.floor(result.expiresAt.getTime() / 1000)).toBe(
      Math.floor(expiry.getTime() / 1000),
    );
  });

  it('is URL-safe, so it survives being pasted into a chat', () => {
    const token = mintLinkToken(randomUUID(), inAnHour());
    expect(token).toMatch(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);
    expect(encodeURIComponent(token)).toBe(token);
  });

  it('rejects a token signed with a different secret', () => {
    const token = mintLinkToken(randomUUID(), inAnHour());
    process.env.LINK_TOKEN_SECRET = 'a-completely-different-secret-key';
    try {
      expect(verifyLinkToken(token)).toEqual({ ok: false, reason: 'bad_signature' });
    } finally {
      process.env.LINK_TOKEN_SECRET = SECRET;
    }
  });

  it('rejects a tampered link id', () => {
    // The attack this exists to stop: swap the id for someone else's link and
    // point their payments at your account.
    const token = mintLinkToken(randomUUID(), inAnHour());
    const [payloadPart, sig] = token.split('.');
    const payload = Buffer.from(payloadPart, 'base64url').toString('utf8');
    const [version, , exp] = payload.split('.');
    const forged = `${Buffer.from(`${version}.${randomUUID()}.${exp}`, 'utf8').toString('base64url')}.${sig}`;

    expect(verifyLinkToken(forged)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('rejects an extended expiry', () => {
    // Equally important: nobody may un-expire a link by editing the payload.
    const token = mintLinkToken(randomUUID(), new Date(Date.now() + 1000));
    const [payloadPart, sig] = token.split('.');
    const payload = Buffer.from(payloadPart, 'base64url').toString('utf8');
    const [version, id] = payload.split('.');
    const later = Math.floor(Date.now() / 1000) + 999_999;
    const forged = `${Buffer.from(`${version}.${id}.${later}`, 'utf8').toString('base64url')}.${sig}`;

    expect(verifyLinkToken(forged)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('rejects an expired token without needing the database', () => {
    const token = mintLinkToken(randomUUID(), new Date(Date.now() - 1000));
    expect(verifyLinkToken(token)).toEqual({ ok: false, reason: 'expired' });
  });

  it('treats the expiry moment as expired, not as valid', () => {
    const at = new Date();
    const token = mintLinkToken(randomUUID(), at);
    expect(verifyLinkToken(token, new Date(at.getTime() + 1)).ok).toBe(false);
  });

  it('rejects garbage without throwing', () => {
    for (const junk of [
      '',
      'nonsense',
      'only.two',
      'a.b.c',
      '.',
      '..',
      `${Buffer.from('v1.no-expiry', 'utf8').toString('base64url')}.AAAA`,
      `${Buffer.from('v2.id.123', 'utf8').toString('base64url')}.AAAA`,
    ]) {
      // A public endpoint must not be crashable by a malformed path segment.
      expect(() => verifyLinkToken(junk)).not.toThrow();
      expect(verifyLinkToken(junk).ok, junk).toBe(false);
    }
  });

  it('rejects a signature of the wrong length rather than throwing', () => {
    // `timingSafeEqual` throws on a length mismatch, and a thrown exception is
    // itself a timing signal.
    const token = mintLinkToken(randomUUID(), inAnHour());
    const [payload] = token.split('.');
    expect(verifyLinkToken(`${payload}.AA`)).toEqual({ ok: false, reason: 'bad_signature' });
  });

  it('refuses to mint without a secret, rather than using a default', () => {
    const previous = process.env.LINK_TOKEN_SECRET;
    try {
      delete process.env.LINK_TOKEN_SECRET;
      // A shared fallback would make every deployment that forgot to set one
      // forgeable, and the symptom — links that work — looks like success.
      expect(() => mintLinkToken(randomUUID(), inAnHour())).toThrow(/LINK_TOKEN_SECRET/);

      process.env.LINK_TOKEN_SECRET = 'too-short';
      expect(() => mintLinkToken(randomUUID(), inAnHour())).toThrow(/16 characters/);
    } finally {
      process.env.LINK_TOKEN_SECRET = previous;
    }
  });

  it('gives every link a distinct token', () => {
    const expiry = inAnHour();
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) seen.add(mintLinkToken(randomUUID(), expiry));
    expect(seen.size).toBe(500);
  });
});

describe('Guest payment ids', () => {
  it('are unguessable and unique', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 500; i++) seen.add(newGuestPaymentId());
    expect(seen.size).toBe(500);
    expect(newGuestPaymentId()).toMatch(/^[0-9a-f]{32}$/);
  });
});
