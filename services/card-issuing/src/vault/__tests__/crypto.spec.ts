import { describe, expect, it } from 'vitest';
import {
  generateCvv,
  generateNetworkToken,
  generatePan,
  hashPin,
  isLuhnValid,
  keyFromHex,
  luhnCheckDigit,
  open,
  PLAINTEXT_CVV,
  PLAINTEXT_PAN,
  seal,
  sealUnlike,
  type Sealed,
  verifyPin,
} from '../crypto.js';

const KEY = keyFromHex('4f6b2d1a9c3e5807b1d4f2a6c8e0937512ab34cd56ef7801923a4b5c6d7e8f90');
const OTHER_KEY = keyFromHex('00112233445566778899aabbccddeeff00112233445566778899aabbccddeeff');

describe('vault encryption', () => {
  it('round-trips a PAN', () => {
    const sealed = seal('4242424242424242', KEY);
    expect(open(sealed, KEY)).toBe('4242424242424242');
  });

  it('never stores the plaintext in the ciphertext', () => {
    const sealed = seal('4242424242424242', KEY);
    // The property the database CHECK also asserts, checked here at the source.
    expect(sealed.ciphertext).not.toContain('4242');
    expect(sealed.ciphertext).not.toMatch(/^[0-9]{12,19}$/);
  });

  it('produces a different ciphertext every time for the same input', () => {
    // If this ever fails, the IV has stopped being random — which with GCM
    // does not merely leak that two cards share a number, it leaks the
    // authentication key. It is the single most important property here.
    const a = seal('4242424242424242', KEY);
    const b = seal('4242424242424242', KEY);
    expect(a.ciphertext).not.toBe(b.ciphertext);
    expect(a.iv).not.toBe(b.iv);
  });

  it('refuses a ciphertext that has been altered', () => {
    const sealed = seal('4242424242424242', KEY);
    const flipped = Buffer.from(sealed.ciphertext, 'base64');
    flipped[0] ^= 0xff;
    expect(() => open({ ...sealed, ciphertext: flipped.toString('base64') }, KEY)).toThrow();
  });

  it('refuses a forged authentication tag', () => {
    const sealed = seal('4242424242424242', KEY);
    const tag = Buffer.from(sealed.tag, 'base64');
    tag[0] ^= 0xff;
    expect(() => open({ ...sealed, tag: tag.toString('base64') }, KEY)).toThrow();
  });

  it('refuses the wrong key', () => {
    const sealed = seal('4242424242424242', KEY);
    expect(() => open(sealed, OTHER_KEY)).toThrow();
  });

  it('rejects a key that is not 32 bytes rather than stretching it', () => {
    // A short key quietly padded is a weak key that reports as strong.
    expect(() => keyFromHex('00112233')).toThrow(/32 bytes/);
    expect(() => keyFromHex('')).toThrow(/32 bytes/);
  });
});

describe('PIN hashing', () => {
  it('verifies the right PIN and refuses the wrong one', () => {
    const stored = hashPin('1234');
    expect(verifyPin('1234', stored)).toBe(true);
    expect(verifyPin('1235', stored)).toBe(false);
  });

  it('salts, so the same PIN hashes differently for two cards', () => {
    expect(hashPin('1234')).not.toBe(hashPin('1234'));
  });

  it('never contains the PIN', () => {
    expect(hashPin('1234')).not.toContain('1234');
  });

  it('returns false rather than throwing on a malformed stored hash', () => {
    // A corrupt row should decline the PIN, not 500 the card.
    expect(verifyPin('1234', 'nonsense')).toBe(false);
    expect(verifyPin('1234', 'scrypt$1$2$3$bm90')).toBe(false);
  });
});

describe('card number generation', () => {
  it('produces Luhn-valid 16-digit PANs on the schemes test ranges', () => {
    for (const scheme of ['visa', 'mastercard'] as const) {
      for (let i = 0; i < 50; i++) {
        const pan = generatePan(scheme);
        expect(pan).toHaveLength(16);
        expect(isLuhnValid(pan)).toBe(true);
        expect(pan.startsWith(scheme === 'visa' ? '424242' : '555555')).toBe(true);
      }
    }
  });

  it('computes the check digit the way a validator does', () => {
    // A known-good Visa test number: 4242424242424242.
    expect(luhnCheckDigit('424242424242424')).toBe(2);
    expect(isLuhnValid('4242424242424242')).toBe(true);
    expect(isLuhnValid('4242424242424243')).toBe(false);
  });

  it('mints distinct PANs', () => {
    const seen = new Set(Array.from({ length: 200 }, () => generatePan('visa')));
    expect(seen.size).toBe(200);
  });

  it('produces a 3-digit CVV', () => {
    for (let i = 0; i < 20; i++) expect(generateCvv()).toMatch(/^[0-9]{3}$/);
  });

  // Phase 0–7 audit: one card in ~1,677 failed to issue because its CVV sealed
  // to four base64 characters that were all digits, which vault_cvv_not_plaintext
  // refuses. The test below forces that draw rather than waiting for it.
  it('seals again when a ciphertext has the shape of a plaintext CVV', () => {
    const draws: Sealed[] = [
      { ciphertext: '4821', iv: 'aXY=', tag: 'dGFn' },
      { ciphertext: '0099', iv: 'aXY=', tag: 'dGFn' },
      { ciphertext: 'q2Z+', iv: 'aXY=', tag: 'dGFn' },
    ];
    let calls = 0;
    const sealed = sealUnlike('123', KEY, PLAINTEXT_CVV, () => draws[calls++]);
    expect(calls).toBe(3);
    expect(sealed.ciphertext).toBe('q2Z+');
  });

  it('gives up loudly rather than store a plaintext-shaped ciphertext', () => {
    expect(() =>
      sealUnlike('123', KEY, PLAINTEXT_CVV, () => ({ ciphertext: '1234', iv: 'aXY=', tag: 'dGFn' })),
    ).toThrow(/unlike a plaintext/);
  });

  it('never hands back a CVV or PAN ciphertext the database would refuse, over many cards', () => {
    for (let i = 0; i < 20_000; i++) {
      const cvv = generateCvv();
      const sealed = sealUnlike(cvv, KEY, PLAINTEXT_CVV);
      expect(PLAINTEXT_CVV.test(sealed.ciphertext)).toBe(false);
      if (i % 2000 === 0) expect(open(sealed, KEY)).toBe(cvv);
    }
    const pan = sealUnlike(generatePan('visa'), KEY, PLAINTEXT_PAN);
    expect(PLAINTEXT_PAN.test(pan.ciphertext)).toBe(false);
  });

  it('mints tokens that are not derived from any PAN', () => {
    const tokens = new Set(Array.from({ length: 200 }, () => generateNetworkToken()));
    expect(tokens.size).toBe(200);
    for (const t of tokens) expect(t).toMatch(/^tok_[0-9a-f]{32}$/);
  });
});
