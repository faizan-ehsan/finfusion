import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { controlBlocked, codeMatches } from '../authorizations.service.js';
import {
  evaluateControls,
  ISSUER_COUNTRY,
  type CardFacts,
  type ControlFacts,
  type Decision,
} from '../../controls/decision.js';

/**
 * The authorization lifecycle — the third thing P05 §Testing names.
 *
 * ## What a unit test can honestly say about a state machine that lives in a
 * database
 *
 * The transitions themselves are enforced by CHECK constraints and a trigger in
 * `0001_cards.sql`: `auth_hold_matches_status`, `auth_captured_within_amount`,
 * `assert_returns_within_capture()`. Those are the real state machine, they run
 * inside Postgres, and the only honest way to test them is against Postgres —
 * which `scripts/verify-cards.mjs` does, in a 42-step walk through
 * auth → 3DS → capture → refund → chargeback.
 *
 * Re-implementing those rules here in TypeScript and asserting the
 * re-implementation would be a test of the copy. So this file tests the two
 * pieces of the lifecycle that *are* pure functions in this process, and both
 * are places where being wrong is silent:
 *
 * 1. the 402/403 split, which decides which screen the app sends the user to
 * 2. the 3DS code comparison, which decides whether a purchase is approved
 */

// --- 1. Every decline the engine can produce is classified ---------------------

const base: CardFacts = {
  status: 'active',
  type: 'virtual',
  asset: 'USD',
  expMonth: 12,
  expYear: 2030,
  merchantLock: null,
  singleUseConsumed: false,
};

const open: ControlFacts = {
  online: true,
  pos: true,
  atm: true,
  contactless: true,
  international: true,
  blockedMccs: [],
};

const req = {
  amountMinor: 10_00n,
  asset: 'USD',
  mcc: '5411',
  channel: 'online' as const,
  merchantId: 'mrc-daily-grocer',
  merchantCountry: ISSUER_COUNTRY,
};

const now = new Date('2026-09-15T12:00:00.000Z');

/**
 * Every way this engine can say no, produced by actually driving it.
 *
 * Written as *scenarios* rather than as a list of code strings, so the list
 * cannot drift into naming a decline the engine no longer emits — which is the
 * usual way a table like this rots. Each entry must genuinely decline, and that
 * is asserted below before anything is classified.
 */
const declines: Array<[name: string, produce: () => Decision]> = [
  ['frozen card', () => evaluateControls({ ...base, status: 'frozen' }, open, [], req, now)],
  ['closed card', () => evaluateControls({ ...base, status: 'closed' }, open, [], req, now)],
  [
    'expired card',
    () => evaluateControls({ ...base, expMonth: 1, expYear: 2020 }, open, [], req, now),
  ],
  [
    'consumed single-use card',
    () =>
      evaluateControls(
        { ...base, type: 'disposable', singleUseConsumed: true },
        open,
        [],
        req,
        now,
      ),
  ],
  [
    'wrong currency',
    () => evaluateControls(base, open, [], { ...req, asset: 'EUR' }, now),
  ],
  [
    'channel switched off',
    () => evaluateControls(base, { ...open, online: false }, [], req, now),
  ],
  [
    'international switched off',
    () =>
      evaluateControls(
        base,
        { ...open, international: false },
        [],
        { ...req, merchantCountry: 'GB' },
        now,
      ),
  ],
  [
    'blocked MCC',
    () => evaluateControls(base, { ...open, blockedMccs: ['5411'] }, [], req, now),
  ],
  [
    'locked to another merchant',
    () => evaluateControls({ ...base, merchantLock: 'mrc-other' }, open, [], req, now),
  ],
  [
    'over a limit',
    () =>
      evaluateControls(
        base,
        open,
        [{ window: 'daily', mcc: null, capMinor: 5_00n, usedMinor: 0n }],
        req,
        now,
      ),
  ],
];

describe('every decline is a decision somebody made', () => {
  for (const [name, produce] of declines) {
    it(`${name} declines with a code`, () => {
      const d = produce();
      expect(d.approved).toBe(false);
      expect(d.code, 'a decline with no code cannot be classified or explained').toBeTruthy();
      expect(d.reason, 'a decline with no reason reaches the user as a blank').toBeTruthy();
    });
  }

  /*
   * The split P05 §API is specific about.
   *
   * 402 means *the card cannot pay for this* — no money, expired, consumed. 403
   * means *this card is not allowed to do this* — a control the cardholder set
   * and can change. The app branches on it: one offers another card, the other
   * offers a settings screen. Sending someone to the wrong one is a small, daily,
   * infuriating failure that produces no error anywhere.
   */
  it('classifies each decline as the user-fixable kind or not', () => {
    const fixableBySettings = new Set([
      'card_frozen',
      'channel_blocked',
      'international_blocked',
      'mcc_blocked',
      'merchant_locked',
      'limit_exceeded',
    ]);

    for (const [name, produce] of declines) {
      const code = produce().code!;
      expect(controlBlocked(code), `${name} (${code}) is on the wrong side of the 402/403 split`)
        .toBe(fixableBySettings.has(code));
    }
  });

  it('a card in good standing with open controls is approved', () => {
    expect(evaluateControls(base, open, [], req, now).approved).toBe(true);
  });

  /*
   * Order, stated as a test because it is a product decision rather than an
   * implementation detail. When a card is frozen *and* over its limit, the user
   * is told it is frozen — unfreezing is the thing to do, and "limit exceeded"
   * would send them to the wrong screen to fix a problem they do not have.
   */
  it('reports the reason the user can act on first', () => {
    const d = evaluateControls(
      { ...base, status: 'frozen' },
      open,
      [{ window: 'daily', mcc: null, capMinor: 1n, usedMinor: 1n }],
      req,
      now,
    );
    expect(d.code).toBe('card_frozen');
  });
});

// --- 2. The 3-D Secure code comparison -----------------------------------------

describe('3DS code comparison', () => {
  /*
   * The stored form, computed here rather than pasted as a literal.
   *
   * A hard-coded hex string would be a second implementation of the hashing,
   * copied by hand, which is exactly the kind of fixture that goes stale without
   * failing: change the prefix or the algorithm and the test still passes
   * against the old digest it was born with. Deriving it means this test is
   * about *comparison*, which is what it claims to be about.
   */
  const stored = `sha256$${createHash('sha256').update('123456').digest('hex')}`;

  it('accepts the code that produced the hash', () => {
    expect(codeMatches('123456', stored)).toBe(true);
  });

  it('rejects a wrong code of the same length', () => {
    expect(codeMatches('000000', stored)).toBe(false);
  });

  /*
   * A stored value of the wrong length must be a rejection, not a throw.
   *
   * `timingSafeEqual` throws on mismatched lengths, and a throw here would be a
   * 500 on the verify endpoint — which turns a malformed row into an outage
   * instead of a decline. The length check in front of it is load-bearing.
   */
  it('rejects rather than throws when the stored hash is malformed', () => {
    expect(() => codeMatches('123456', 'not-a-hash')).not.toThrow();
    expect(codeMatches('123456', 'not-a-hash')).toBe(false);
    expect(codeMatches('123456', '')).toBe(false);
  });

  it('is not fooled by a prefix', () => {
    expect(codeMatches('12345', stored)).toBe(false);
    expect(codeMatches('1234567', stored)).toBe(false);
  });
});
