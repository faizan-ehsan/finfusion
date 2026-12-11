import { describe, expect, it } from 'vitest';
import {
  evaluateControls,
  isExpired,
  ISSUER_COUNTRY,
  type AuthRequest,
  type CardFacts,
  type Channel,
  type ControlFacts,
  type LimitFact,
} from '../decision.js';

/**
 * The control-evaluation matrix P05 §Testing asks for.
 *
 * Exhaustive rather than representative, which is only affordable because
 * `decision.ts` is pure — no database, no clock of its own, no service. That
 * was the reason for separating it.
 */

const NOW = new Date('2026-06-15T12:00:00Z');

const card = (over: Partial<CardFacts> = {}): CardFacts => ({
  status: 'active',
  type: 'virtual',
  asset: 'USD',
  expMonth: 6,
  expYear: 2029,
  merchantLock: null,
  singleUseConsumed: false,
  ...over,
});

const controls = (over: Partial<ControlFacts> = {}): ControlFacts => ({
  online: true,
  pos: true,
  atm: true,
  contactless: true,
  international: true,
  blockedMccs: [],
  ...over,
});

const request = (over: Partial<AuthRequest> = {}): AuthRequest => ({
  amountMinor: 42_50n,
  asset: 'USD',
  mcc: '5411',
  channel: 'pos',
  merchantId: 'mrc-daily-grocer',
  merchantCountry: ISSUER_COUNTRY,
  ...over,
});

const evaluate = (
  c: CardFacts = card(),
  ctl: ControlFacts = controls(),
  limits: LimitFact[] = [],
  r: AuthRequest = request(),
) => evaluateControls(c, ctl, limits, r, NOW);

describe('the happy path', () => {
  it('approves an ordinary purchase', () => {
    expect(evaluate()).toEqual({ approved: true });
  });
});

describe('card state', () => {
  it('declines a frozen card', () => {
    const d = evaluate(card({ status: 'frozen' }));
    expect(d.approved).toBe(false);
    expect(d.code).toBe('card_frozen');
    // The reason has to tell the user what to do, not restate the code.
    expect(d.reason).toMatch(/unfreeze/i);
  });

  it('declines a closed card, and does not suggest unfreezing it', () => {
    const d = evaluate(card({ status: 'closed' }));
    expect(d.code).toBe('card_closed');
    expect(d.reason).not.toMatch(/unfreeze/i);
  });

  it('declines an expired card', () => {
    expect(evaluate(card({ expYear: 2020 })).code).toBe('card_expired');
  });

  it('declines a disposable card that has already been used', () => {
    const d = evaluate(card({ type: 'disposable', singleUseConsumed: true }));
    expect(d.code).toBe('card_consumed');
  });

  it('allows a disposable card that has not been used', () => {
    expect(evaluate(card({ type: 'disposable' })).approved).toBe(true);
  });

  it('reports the frozen card even when a limit would also have blocked it', () => {
    // When several reasons apply the user is told the one they can act on.
    // "Limit exceeded" would send them to the wrong screen.
    const d = evaluate(
      card({ status: 'frozen' }),
      controls(),
      [{ window: 'daily', mcc: null, capMinor: 1_00n, usedMinor: 0n }],
    );
    expect(d.code).toBe('card_frozen');
  });
});

describe('card expiry is through the last day of the month', () => {
  it('is still valid on the first of its expiry month', () => {
    // The classic off-by-one-month card bug: a card marked 06/26 works through
    // the whole of June 2026.
    expect(isExpired({ expMonth: 6, expYear: 2026 }, NOW)).toBe(false);
  });

  it('is still valid on the last day of its expiry month', () => {
    expect(isExpired({ expMonth: 6, expYear: 2026 }, new Date('2026-06-30T23:59:59Z'))).toBe(false);
  });

  it('is expired on the first of the following month', () => {
    expect(isExpired({ expMonth: 6, expYear: 2026 }, new Date('2026-07-01T00:00:00Z'))).toBe(true);
  });

  it('is expired for any earlier year regardless of month', () => {
    expect(isExpired({ expMonth: 12, expYear: 2025 }, NOW)).toBe(true);
  });

  it('is valid for any later year regardless of month', () => {
    expect(isExpired({ expMonth: 1, expYear: 2027 }, NOW)).toBe(false);
  });
});

describe('currency', () => {
  it('declines a purchase in an asset the card is not denominated in', () => {
    const d = evaluate(card({ asset: 'USD' }), controls(), [], request({ asset: 'PKR' }));
    expect(d.code).toBe('wrong_currency');
    expect(d.reason).toContain('USD');
  });
});

describe('channel controls', () => {
  const channels: Channel[] = ['online', 'pos', 'atm', 'contactless'];

  it.each(channels)('allows %s when its control is on', (channel) => {
    expect(evaluate(card(), controls(), [], request({ channel })).approved).toBe(true);
  });

  it.each(channels)('declines %s when its control is off', (channel) => {
    const d = evaluate(card(), controls({ [channel]: false }), [], request({ channel }));
    expect(d.code).toBe('channel_blocked');
  });

  it.each(channels)('turning %s off does not affect the other channels', (off) => {
    // The matrix property that matters: one toggle, one channel. A switch
    // statement with a fallthrough would fail here and nowhere else.
    for (const channel of channels.filter((c) => c !== off)) {
      const d = evaluate(card(), controls({ [off]: false }), [], request({ channel }));
      expect(d.approved, `${off} off should not block ${channel}`).toBe(true);
    }
  });
});

describe('international', () => {
  it('allows a domestic purchase with international off', () => {
    const d = evaluate(card(), controls({ international: false }), [], request({ merchantCountry: ISSUER_COUNTRY }));
    expect(d.approved).toBe(true);
  });

  it('declines a foreign purchase with international off', () => {
    const d = evaluate(card(), controls({ international: false }), [], request({ merchantCountry: 'GB' }));
    expect(d.code).toBe('international_blocked');
  });

  it('allows a foreign purchase with international on', () => {
    const d = evaluate(card(), controls({ international: true }), [], request({ merchantCountry: 'GB' }));
    expect(d.approved).toBe(true);
  });

  it('reports the channel rather than the country when both are blocked', () => {
    const d = evaluate(
      card(),
      controls({ online: false, international: false }),
      [],
      request({ channel: 'online', merchantCountry: 'GB' }),
    );
    expect(d.code).toBe('channel_blocked');
  });
});

describe('merchant lock', () => {
  it('allows the locked merchant', () => {
    const d = evaluate(card({ merchantLock: 'mrc-streamly' }), controls(), [], request({ merchantId: 'mrc-streamly' }));
    expect(d.approved).toBe(true);
  });

  it('declines every other merchant', () => {
    const d = evaluate(card({ merchantLock: 'mrc-streamly' }), controls(), [], request({ merchantId: 'mrc-daily-grocer' }));
    expect(d.code).toBe('merchant_locked');
  });
});

describe('blocked MCCs', () => {
  it('declines a blocked MCC', () => {
    const d = evaluate(card(), controls({ blockedMccs: ['5411'] }), [], request({ mcc: '5411' }));
    expect(d.code).toBe('mcc_blocked');
  });

  it('leaves other MCCs alone', () => {
    const d = evaluate(card(), controls({ blockedMccs: ['7995'] }), [], request({ mcc: '5411' }));
    expect(d.approved).toBe(true);
  });
});

describe('limits', () => {
  it('approves spend exactly at the cap', () => {
    // A limit of 100 means 100 is allowed. Off-by-one here is a user complaint.
    const d = evaluate(card(), controls(), [{ window: 'daily', mcc: null, capMinor: 100_00n, usedMinor: 57_50n }], request({ amountMinor: 42_50n }));
    expect(d.approved).toBe(true);
  });

  it('declines one minor unit over the cap', () => {
    const d = evaluate(card(), controls(), [{ window: 'daily', mcc: null, capMinor: 100_00n, usedMinor: 57_50n }], request({ amountMinor: 42_51n }));
    expect(d.code).toBe('limit_exceeded');
  });

  it('checks every applicable limit, not just the first', () => {
    // A card may carry a daily cap, a monthly cap and an MCC cap at once, and
    // passing one says nothing about the others. An early return after the
    // first match would approve this.
    const limits: LimitFact[] = [
      { window: 'daily', mcc: null, capMinor: 1_000_00n, usedMinor: 0n },
      { window: 'monthly', mcc: null, capMinor: 50_00n, usedMinor: 40_00n },
    ];
    expect(evaluate(card(), controls(), limits, request({ amountMinor: 42_50n })).code).toBe('limit_exceeded');
  });

  it('applies an MCC limit only to that MCC', () => {
    const limits: LimitFact[] = [{ window: 'monthly', mcc: '7995', capMinor: 10_00n, usedMinor: 9_00n }];
    expect(evaluate(card(), controls(), limits, request({ mcc: '5411' })).approved).toBe(true);
    expect(evaluate(card(), controls(), limits, request({ mcc: '7995' })).code).toBe('limit_exceeded');
  });

  it('distinguishes the daily and monthly windows for the same MCC', () => {
    const limits: LimitFact[] = [
      { window: 'daily', mcc: '5411', capMinor: 20_00n, usedMinor: 0n },
      { window: 'monthly', mcc: '5411', capMinor: 500_00n, usedMinor: 0n },
    ];
    expect(evaluate(card(), controls(), limits, request({ amountMinor: 25_00n })).code).toBe('limit_exceeded');
    expect(evaluate(card(), controls(), limits, request({ amountMinor: 15_00n })).approved).toBe(true);
  });

  it('approves when no limits are set at all', () => {
    expect(evaluate(card(), controls(), []).approved).toBe(true);
  });
});
